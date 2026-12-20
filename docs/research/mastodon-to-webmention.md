# Mastodon to Webmention: how Bridgy generates and sends Webmentions

Bridgy turns a Mastodon account into a Webmention *sender*. A `poll` task fetches the account's recent statuses through granary, converts each status to ActivityStreams 1, and runs original post discovery over the status content and over the author's own h-feed to find candidate target URLs. Targets are stored on a `Response` datastore entity, which enqueues a `propagate` task; that task discovers each target's Webmention endpoint, POSTs `source`/`target` as `application/x-www-form-urlencoded`, and records the outcome per target. The Webmention `source` is a Bridgy-hosted microformats2 page at `https://brid.gy/{type}/mastodon/{address}/{status_id}`, which the receiver fetches to verify the link; the Mastodon permalink is used for discovery and matching, and as the object URL rendered on that page.

Code references are to the local snapshot at [bridgy-main/](../../bridgy-main) unless marked otherwise. Granary and webutil are not vendored; their references are to upstream `main` at the commits listed in [Drift from upstream](#drift-from-upstream).

## End-to-end walkthrough

### 1. A Mastodon account becomes a `Source`

The [`Mastodon`](../../bridgy-main/mastodon.py) model is a `models.Source` subclass whose key id is the fully qualified address, `@user@instance` (lower-cased via `USERNAME_KEY_ID`), with `SHORT_NAME = 'mastodon'`, `CAN_PUBLISH = True`, `HAS_BLOCKS = True`, and instance-specific type labels (`post` = "toot", `repost` = "boost"): [mastodon.py:54-74](../../bridgy-main/mastodon.py#L54-L74).

Auth lives in a separate `oauth_dropins.mastodon.MastodonAuth` entity referenced by `Source.auth_entity` ([models.py:151-154](../../bridgy-main/models.py#L151-L154)). `Mastodon.new()` reads that entity's `user_json` for `url`, `display_name`/`username`, and `avatar` ([mastodon.py:81-97](../../bridgy-main/mastodon.py#L81-L97)); `instance()` and `_split_address()` derive the instance domain from the key id ([mastodon.py:99-111](../../bridgy-main/mastodon.py#L99-L111)). Listen signs in with `read:accounts`, `read:blocks`, `read:notifications`, `read:search`, `read:statuses`; publish adds `write:statuses`, `write:favourites`, `write:media` ([mastodon.py:19-31](../../bridgy-main/mastodon.py#L19-L31), matching Mastodon's [OAuth scopes](https://docs.joinmastodon.org/api/oauth-scopes/)).

URLs that go through `Source.canonicalize_url` are normalized by a per-instance canonicalizer built from the authenticated instance domain ([mastodon.py:76-79](../../bridgy-main/mastodon.py#L76-L79) → [models.py:770-775](../../bridgy-main/models.py#L770-L775) → [webutil `UrlCanonicalizer`](https://github.com/snarfed/webutil/blob/04dc1f9f80ca223e33964c9c710903d514d0a97e/webutil/util.py#L2140-L2232)), which forces the https scheme, strips query/fragment, and returns `None` for any URL whose domain is not the instance or a subdomain of it. That domain check is what keeps Mastodon permalink matching instance-scoped.

Cursor and bookkeeping state is on the `Source`: `last_polled`, `last_poll_attempt`, `last_webmention_sent`, `last_public_post`, `last_hfeed_refetch`, `last_syndication_url`, `last_feed_syndication_url`, `last_activity_id`, `last_activities_etag`, `last_activities_cache_json`, `seen_responses_cache_json`, `webmention_endpoint`, and `domains`/`domain_urls` for the user's own web sites ([models.py:137-183](../../bridgy-main/models.py#L137-L183)). `domain_urls`/`domains` come from the profile links on `user_json`, excluding the Mastodon instance's own domain ([models.py:687-734](../../bridgy-main/models.py#L687-L734)).

Signup enqueues the first two poll tasks ([models.py:635-637](../../bridgy-main/models.py#L635-L637)).

### 2. Poll scheduling

Polling is self-perpetuating. Each `Poll` task re-enqueues the next one ([tasks.py:119-120](../../bridgy-main/tasks.py#L119-L120)), the interval comes from [`Source.poll_period()`](../../bridgy-main/models.py#L345-L367) (30 min inside the 7-day grace period and while the last Webmention is under a week old, 5 hours when the last Webmention is 7 to 30 days old, 24 h when none has ever been sent or the last one is over 30 days old, and `RATE_LIMITED_POLL`, itself 24 h, while the silo is rate limiting Bridgy), and the task ETA is jittered by ±20% to avoid thundering herds ([util.py:115-132](../../bridgy-main/util.py#L115-L132)).

Three things drive the loop:

* the initial `poll-now` + `poll` pair at signup ([models.py:635-637](../../bridgy-main/models.py#L635-L637));
* the cron job `replace missing poll tasks` every 4 hours ([cron.yaml:5-8](../../bridgy-main/cron.yaml#L5-L8)) → [`/cron/replace_poll_tasks`](../../bridgy-main/cron.py#L39-L50), which re-adds a poll task for any enabled listen source whose `last_poll_attempt` is over 2 days old;
* the manual `POST /poll-now` ([pages.py:387-392](../../bridgy-main/pages.py#L387-L392)) and `POST /crawl-now`, which forces an h-feed refetch ([pages.py:395-410](../../bridgy-main/pages.py#L395-L410)).

### 3. Fetching statuses from Mastodon

[`Poll.dispatch_request`](../../bridgy-main/tasks.py#L71-L126) loads the source by urlsafe key from the task body, drops the task if the source is missing, disabled, or lacks the `listen` feature, and discards duplicate poll tasks by comparing the `last_polled` value in the payload against the entity ([tasks.py:81-85](../../bridgy-main/tasks.py#L81-L85)). It then marks `poll_status` and calls [`Poll.poll`](../../bridgy-main/tasks.py#L128-L228), whose docstring lists the five steps (fetch, extract, filter seen, store + enqueue, maybe refetch syndication URLs) at [tasks.py:55-64](../../bridgy-main/tasks.py#L55-L64).

The fetch itself is one call ([tasks.py:150-153](../../bridgy-main/tasks.py#L150-L153)):

```python
resp = source.get_activities_response(
  fetch_replies=True, fetch_likes=True, fetch_shares=True,
  fetch_mentions=True, count=30, etag=source.last_activities_etag,
  min_id=source.last_activity_id, cache=cache)
```

[`Source.get_activities_response`](../../bridgy-main/models.py#L414-L445) defaults `group_id` to `gr_source.SELF` and rewrites every silo id into a tag URI, so a status id ends up as `tag:<instance>:<status_id>`. Granary's Mastodon source then issues, for `group_id == SELF`:

* `GET /api/v1/accounts/:id/statuses?limit=30` ([granary/mastodon.py:24](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/mastodon.py#L24), [:442-443](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/mastodon.py#L442-L443)) — the account's statuses, which per the [accounts API docs](https://docs.joinmastodon.org/methods/accounts/#statuses) default to 20 and cap at 40 per page;
* `GET /api/v1/statuses/:id/context` for reply descendants when `replies_count` changed ([granary/mastodon.py:462-470](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/mastodon.py#L462-L470));
* `GET /api/v1/statuses/:id/favourited_by` and `/reblogged_by` for likes and boosts when those counts changed ([granary/mastodon.py:472-483](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/mastodon.py#L472-L483));
* `GET /api/v1/notifications?exclude_types[]=follow&exclude_types[]=favourite&exclude_types[]=reblog` for `mention` notifications, i.e. toots that mention the user ([granary/mastodon.py:485-493](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/mastodon.py#L485-L493), [notifications docs](https://docs.joinmastodon.org/methods/notifications/)).

For Mastodon, `min_id` and `etag` are accepted by granary's base signature ([granary/source.py:259-296](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/source.py#L259-L296)) but the Mastodon implementation has no `min_id` or `etag` parameter and no occurrence of either name, so both land in `**kwargs` and are ignored. There is no server-side cursor for Mastodon polls.

### 4. Status to ActivityStreams

Granary maps each Mastodon status to an AS1 object: `id` from `uri` (falling back to `tag_uri(id)`), `numeric_id` from `id`, `url` from `url`, `published` from `created_at`, `content` from `content`, media into `attachments`, `mentions` into person `tags`, `tags` into hashtag tags, and the link `card` into an `article` tag ([granary/mastodon.py:567-663](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/mastodon.py#L567-L663)). Two Mastodon API distinctions matter here, both documented on the [Status entity](https://docs.joinmastodon.org/entities/Status/): `id` is the local database id while `uri` is the federation URI, and `url` is the status's HTML permalink. Bridgy uses `uri` as the AS1 id and `url` as the discoverable permalink.

Reblogs (boosts) become a `share` activity whose `object` is the boosted status ([granary/mastodon.py:547-553](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/mastodon.py#L547-L553)), and replies carry `inReplyTo` with a `url` of `{instance}/web/statuses/{id}` ([granary/mastodon.py:666-675](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/mastodon.py#L666-L675)). `content` is taken from the status's `content` field when present; per the Status docs, a deleted status returns `text` instead of `content`.

### 5. Post selection and filters

Public visibility only. [`is_public()`](../../bridgy-main/tasks.py#L30-L34) requires `as1.is_public(obj, unlisted=False)` for the activity, its object, and its author/actor, and `backfeed` splits activities into `public` and `private` on that basis ([tasks.py:249-269](../../bridgy-main/tasks.py#L249-L269)). Granary maps Mastodon's `visibility` field onto the AS1 audience alias `@<visibility>` ([granary/mastodon.py:677-682](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/mastodon.py#L677-L682)), and with `unlisted=False`, `as1.is_public` treats only the `@public` alias as public ([granary/as1.py:276-323](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/as1.py#L276-L323)). Net effect: `public` passes; `unlisted`, `private` and `direct` are treated as private and are not backfed.

Other filters:

* Replies, likes, reactions, boosts and RSVPs are extracted from `object.replies.items` and `object.tags` ([tasks.py:309-315](../../bridgy-main/tasks.py#L309-L315)). Individual responses are dropped if they have no id, if their author is in the source's block list (`source.is_blocked`, [models.py:855-882](../../bridgy-main/models.py#L855-L882)), if their author opts out via `#nobot`/`#nobridge` in their profile ([util.py:355-380](../../bridgy-main/util.py#L355-L380)), or if they are non-public ([tasks.py:319-331](../../bridgy-main/tasks.py#L319-L331)).
* Boosts are kept: `include_shares` is not passed, so granary's default `True` applies ([granary/mastodon.py:407-412](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/mastodon.py#L407-L412)). Their response type is `repost` ([models.py:40-57](../../bridgy-main/models.py#L40-L57)), and `is_quote_mention` additionally detects quoted `note`/`article` attachments authored by the source user ([tasks.py:37-42](../../bridgy-main/tasks.py#L37-L42)).
* Media-only statuses get no special treatment; they simply yield no candidate links.
* `search_for_links` is called first in the poll ([tasks.py:147](../../bridgy-main/tasks.py#L147)) but the base implementation returns an empty list ([models.py:403-412](../../bridgy-main/models.py#L403-L412)) and `mastodon.py` does not override it, so Mastodon ingestion is the account's own statuses plus mention notifications only.
* Deleted statuses/accounts surface as missing content or HTTP 404; the profile-picture cron treats 404 as "skip" ([cron.py:76-84](../../bridgy-main/cron.py#L76-L84)). There is no dedicated deleted-status handling in the Mastodon path.

### 6. Avoiding reprocessing

`seen_responses_cache_json` on the source entity ([models.py:180](../../bridgy-main/models.py#L180)) stores pruned JSON of every response seen last round. `backfeed` removes any response whose stored copy is unchanged according to `as1.activity_changed`, unless the cached copy gained activities ([tasks.py:344-353](../../bridgy-main/tasks.py#L344-L353)). The remaining responses are persisted and, on collision, merged by `Webmentions.get_or_save` ([models.py:919-945](../../bridgy-main/models.py#L919-L945)).

`last_activity_id` is still advanced and stored for diagnostics ([tasks.py:167-185](../../bridgy-main/tasks.py#L167-L185)) even though the Mastodon API call ignores it, and `last_activities_cache_json` keeps granary's per-status `replies_count`/`favourites_count`/`reblogs_count` markers so that reply, like and boost fetches are skipped when those counts are unchanged ([tasks.py:187-191](../../bridgy-main/tasks.py#L187-L191), [granary/mastodon.py:464-483](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/mastodon.py#L464-L483)).

### 7. Target discovery, part 1: links out of the status

[`original_post_discovery.discover`](../../bridgy-main/original_post_discovery.py#L52-L170) is the entry point. It calls granary's [`as1.original_post_discovery`](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/as1.py#L548-L640), which builds candidates from:

* URLs in `attachments` and `tags` whose `objectType` is `article`, `link`, `mention`, `note`, or absent — for Mastodon this includes mention URLs, hashtag URLs and the link `card` ([granary/as1.py:584-586](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/as1.py#L584-L586));
* links extracted from the HTML `content` string by `util.extract_links` ([granary/as1.py:581-588](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/as1.py#L581-L588)) — this is where a URL typed into the toot body becomes a candidate;
* `upstreamDuplicates` and `targetUrl`;
* permashortcitations matched by regex in the plain content text ([granary/as1.py:590-594](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/as1.py#L590-L594)).

Candidates are cleaned and deduped, ellipsized URLs are dropped, and up to `MAX_ORIGINAL_CANDIDATES` (10) are resolved with HEAD redirects; final URLs are added alongside their originals ([granary/as1.py:596-612](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/as1.py#L596-L612), [original_post_discovery.py:39-47](../../bridgy-main/original_post_discovery.py#L39-L47)). A URL lands in `originals` when its domain or a parent of it is in `source.domains` (the user's registered web sites), otherwise in `mentions` ([granary/as1.py:614-640](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/as1.py#L614-L640)).

Bridgy then post-processes ([original_post_discovery.py:90-143](../../bridgy-main/original_post_discovery.py#L90-L143)):

* URLs of person tags who are not the author are removed from both sets, so only the author's own mention URL survives ([original_post_discovery.py:94-99](../../bridgy-main/original_post_discovery.py#L94-L99));
* if the activity's actor/author id does not match the source's key id or tag URI, every original is demoted to a mention — someone else's post can only produce mentions ([original_post_discovery.py:102-113](../../bridgy-main/original_post_discovery.py#L102-L113));
* quoted `note`/`article` attachments authored by the source user are recursed into, and their originals become mentions ([original_post_discovery.py:115-123](../../bridgy-main/original_post_discovery.py#L115-L123));
* both sets are capped at 10 ([original_post_discovery.py:125-130](../../bridgy-main/original_post_discovery.py#L125-L130));
* each URL goes through [`util.get_webmention_target`](../../bridgy-main/util.py#L304-L345), which follows redirects with HEAD, requires `text/html`/`text/mf2+html`, requires an http(s) scheme, rejects the blocklist, and returns the final URL (plus the pre-redirect URL when `include_redirect_sources`), while the source's own silo domain is filtered out separately in the local `resolve()` closure ([original_post_discovery.py:132-143](../../bridgy-main/original_post_discovery.py#L132-L143)).

Two more hooks are Mastodon-specific. `_inject_user_urls` adds the user's own site URLs as `urls` on their person tag so an @-mention of themselves resolves to their domain ([models.py:483-489](../../bridgy-main/models.py#L483-L489)), and in poll step 2 those URLs are merged into the activity's `mentions` ([tasks.py:282-295](../../bridgy-main/tasks.py#L282-L295)).

### 8. Target discovery, part 2: POSSE post discovery (h-feed `u-syndication`)

If the source has author URLs, `discover` also reverse-maps the status to the user's own-site post. It takes the status's canonical permalink (`object.url` or `activity.url`), canonicalizes it with the instance-scoped canonicalizer, and calls [`_posse_post_discovery`](../../bridgy-main/original_post_discovery.py#L219-L276) ([original_post_discovery.py:145-170](../../bridgy-main/original_post_discovery.py#L145-L170)).

`_posse_post_discovery` queries `SyndicatedPost` for rows with `syndication == status permalink` under the source ancestor (plus a prefix query for fragment variants when `IGNORE_SYNDICATION_LINK_FRAGMENTS`) ([original_post_discovery.py:239-248](../../bridgy-main/original_post_discovery.py#L239-L248)). On a miss with `fetch_hfeed`, it fetches each author URL and its feeds:

* [`_process_author`](../../bridgy-main/original_post_discovery.py#L279-L403) fetches the author page as mf2, takes `h-feed` children (or top-level items), also tries `rel=feed` links and `alternate` links of type `text/mf2+html`, and adds any newly found feed domain to `source.domains` ([original_post_discovery.py:313-348](../../bridgy-main/original_post_discovery.py#L313-L348));
* entries are sorted by `dt-updated`/`dt-published` and capped at `MAX_PERMALINK_FETCHES` (10, or 50 for beta users) ([original_post_discovery.py:350-373](../../bridgy-main/original_post_discovery.py#L350-L373));
* for each h-entry permalink, [`process_entry`](../../bridgy-main/original_post_discovery.py#L456-L558) reads `u-syndication` from the h-feed copy first ([original_post_discovery.py:489-493](../../bridgy-main/original_post_discovery.py#L489-L493)); failing that (and if the last feed-level syndication link is not fresh) it fetches the permalink and reads both `rel=syndication` from the parsed mf2 `rels` and `u-syndication` from every h-entry ([original_post_discovery.py:498-529](../../bridgy-main/original_post_discovery.py#L498-L529));
* each syndication URL is canonicalized to the source's form and stored as `SyndicatedPost(syndication=<silo status URL>, original=<own-site post URL>)` via a transactional check-and-set ([original_post_discovery.py:561-599](../../bridgy-main/original_post_discovery.py#L561-L599), [models.py:1144-1226](../../bridgy-main/models.py#L1144-L1226)).

Negative results are cached too: a blank `SyndicatedPost` is inserted so the permalink is not refetched ([original_post_discovery.py:266-271](../../bridgy-main/original_post_discovery.py#L266-L271), [:540-547](../../bridgy-main/original_post_discovery.py#L540-L547)), and relationships that disappear from the site are deleted ([original_post_discovery.py:531-538](../../bridgy-main/original_post_discovery.py#L531-L538)). Matches add `original` to the `originals` set, which is what lets Bridgy send a Webmention to the user's own site for a Mastodon interaction that contains no link back to it.

Refetching is opportunistic: when `should_refetch()` is true (only if a `rel=syndication` link has ever been seen), the poll re-runs the author crawl and re-opens previously complete responses for targets that were newly discovered ([models.py:369-380](../../bridgy-main/models.py#L369-L380), [tasks.py:200-228](../../bridgy-main/tasks.py#L200-L228), [:418-463](../../bridgy-main/tasks.py#L418-L463)).

### 9. Which link becomes the target, and why

[`targets_for_response`](../../bridgy-main/original_post_discovery.py#L197-L216) is the decision point, keyed on the response type:

| Response type (`Response.get_type`) | Webmention targets |
| --- | --- |
| `post` | `mentions` only |
| `comment` | `originals` + `mentions` |
| `like`, `react`, `repost`, `rsvp` | `originals` only |

For a root toot, Webmention targets are its links to *other* sites and the people it mentions; a link to the user's own site is classified as an `original` and is dropped for the `post` type. Replies, likes, boosts and RSVPs aim at the `originals`, which come from either a link or citation to the user's own domain in the response content or from the POSSE-discovered original of the activity the response hangs off, found through the `SyndicatedPost` reverse lookup. That reverse lookup is the whole point: it "supports posts without a backlink or citation" ([original_post_discovery.py:1-23](../../bridgy-main/original_post_discovery.py#L1-L23)).

### 10. From targets to a `Response` entity and a `propagate` task

`backfeed` runs discovery once per activity and caches the results on the activity dict so multiple responses for the same activity reuse them ([tasks.py:369-378](../../bridgy-main/tasks.py#L369-L378)). It then builds the entity ([tasks.py:398-411](../../bridgy-main/tasks.py#L398-L411)):

```python
resp_entity = Response(
  id=id,                                   # tag URI of the silo response
  source=source.key,
  activities_json=[...],
  response_json=json_dumps(pruned_response),
  type=resp_type,
  unsent=list(urls_to_activity.keys()),    # the Webmention targets
  failed=list(too_long),
  original_posts=resp.get('originals', []))
```

Targets longer than Datastore's max string length go straight to `failed` ([tasks.py:388-393](../../bridgy-main/tasks.py#L388-L393)). `Response.get_or_save` merges the new target sets into any existing entity, and calls `add_task()` when `unsent` or `error` gained anything ([models.py:919-945](../../bridgy-main/models.py#L919-L945), [:996-997](../../bridgy-main/models.py#L996-L997), [:1004-1044](../../bridgy-main/models.py#L1004-L1044)). `add_task` is [`util.add_propagate_task`](../../bridgy-main/util.py#L135-L137), which enqueues a `propagate` task whose form-encoded body is `response_key=<urlsafe datastore key>` ([util.py:151-177](../../bridgy-main/util.py#L151-L177)).

The `POST /discover` handler runs a single-post backfeed through the same code path via [`Discover.dispatch_request`](../../bridgy-main/tasks.py#L509-L552), which also enqueues a discover task for the parent of a reply ([pages.py:437-470](../../bridgy-main/pages.py#L437-L470), [tasks.py:546-550](../../bridgy-main/tasks.py#L546-L550)).

### 11. The Webmention `source` URL

[`PropagateResponse.source_url`](../../bridgy-main/tasks.py#L809-L842) chooses the activity for the target from the entity's `urls_to_activity` map, takes `activity['id']` (a tag URI such as `tag:mastodon.social:109123...`), strips the tag URI with `util.parse_tag_uri` ([webutil/util.py:506-517](https://github.com/snarfed/webutil/blob/04dc1f9f80ca223e33964c9c710903d514d0a97e/webutil/util.py#L506-L517)), and builds:

```
https://brid.gy/{type}/{silo}/{source_key_id}/{post_id}[/{response_id}[/{reaction_id}]]
```

with `type` from the entity (`post`, `comment`, `like`, `react`, `repost`, `rsvp`) and Mastodon's `format_for_source_url` being the identity function ([models.py:529-540](../../bridgy-main/models.py#L529-L540)). For a comment the responder's status id is appended; for likes, reacts, reposts and RSVPs the responder's user id is appended, extracted from the response key's tag URI ([tasks.py:832-840](../../bridgy-main/tasks.py#L832-L840)). A concrete example is therefore `https://brid.gy/comment/mastodon/@user@instance.example/109123456789/109123456999`.

That URL is the Webmention `source`, and it is served by Bridgy itself: `/post/<site>/<key_id>/<post_id>`, `/comment/...`, `/like/...`, `/react/...`, `/repost/...`, `/rsvp/...` ([handlers.py:342-353](../../bridgy-main/handlers.py#L342-L353)). The handler refetches the item, re-runs discovery with `fetch_hfeed=False`, and puts the discovered originals into `object.upstreamDuplicates` plus mentions into `tags` ([handlers.py:222-243](../../bridgy-main/handlers.py#L222-L243), [:246-273](../../bridgy-main/handlers.py#L246-L273), [:276-327](../../bridgy-main/handlers.py#L276-L327)). Granary's mf2 conversion folds `upstreamDuplicates` into the mf2 `url` property ([granary/microformats2.py:262-263](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/microformats2.py#L262-L263)), and the HTML renderer emits the extra URLs as empty `<a class="u-url" href="...">` anchors ([granary templates/macros.html:74-77](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/templates/macros.html#L74-L77)). That anchor is what a receiver finds when it GETs `source` to verify that the source links to the target, as the [Webmention spec §3.2.2](https://www.w3.org/TR/webmention/#webmention-verification) requires.

### 12. Endpoint discovery

[`SendWebmentions.do_send_webmentions`](../../bridgy-main/tasks.py#L596-L671) is the send loop. For each target it (re)runs `util.get_webmention_target` to resolve redirects and re-check HTML/blocklist status, since those checks may not have run during the poll ([tasks.py:602-612](../../bridgy-main/tasks.py#L602-L612)), then looks up the endpoint cache keyed by scheme + domain (plus `/` for home pages) ([util.py:218-234](../../bridgy-main/util.py#L218-L234), cache is a 5000-entry 2-hour `TTLCache`, [util.py:111-112](../../bridgy-main/util.py#L111-L112)). On a miss it calls webutil's [`discover`](https://github.com/snarfed/webutil/blob/04dc1f9f80ca223e33964c9c710903d514d0a97e/webutil/webmention.py#L25-L87) with `follow_meta_refresh=True` and caches the result, storing the sentinel string `NONE` when no endpoint was found ([tasks.py:622-635](../../bridgy-main/tasks.py#L622-L635), sentinel at [:24-25](../../bridgy-main/tasks.py#L24-L25)).

`discover` performs a GET of the target and checks, in this order: an HTTP `Link:` header matched by the regex `<([^>]+)>; rel=["']?(https?://)?webmention(\.org/?)?["']?`, then, when the content type is `text/html`, `<link>` and `<a>` elements with `rel` of `webmention` or `http://webmention.org/`, then a client-side `<meta http-equiv=refresh>` when `follow_meta_refresh` is set ([webutil/webmention.py:14-15, 49-87](https://github.com/snarfed/webutil/blob/04dc1f9f80ca223e33964c9c710903d514d0a97e/webutil/webmention.py#L14-L87)). Endpoints are resolved relative to the target URL and stripped of fragments; non-2xx status codes do not stop discovery, matching the spec's [sender discovery](https://www.w3.org/TR/webmention/#sender-discovers-receiver-webmention-endpoint) section.

### 13. The HTTP POST

If an endpoint was found, Bridgy calls webutil's [`send`](https://github.com/snarfed/webutil/blob/04dc1f9f80ca223e33964c9c710903d514d0a97e/webutil/webmention.py#L90-L124) ([tasks.py:637-643](../../bridgy-main/tasks.py#L637-L643)):

```python
resp = webmention.send(endpoint, source_url, target, headers=headers,
                       timeout=WEBMENTION_SEND_TIMEOUT.total_seconds())
```

* method: `POST` (via `requests.Session.post`, [webutil/util.py:2009-2010](https://github.com/snarfed/webutil/blob/04dc1f9f80ca223e33964c9c710903d514d0a97e/webutil/util.py#L2009-L2010));
* body: `data={'source': source, 'target': target}`, which requests encodes as `application/x-www-form-urlencoded` with `Content-Type: application/x-www-form-urlencoded` — exactly the encoding [Webmention §3.1.3](https://www.w3.org/TR/webmention/#sender-notifies-receiver) requires;
* headers: `Accept: */*` set by `send` ([webutil/webmention.py:112](https://github.com/snarfed/webutil/blob/04dc1f9f80ca223e33964c9c710903d514d0a97e/webutil/webmention.py#L112)) plus `util.request_headers(source=g.source)`, which returns `{}` except for the one content-negotiation domain `rhiaro.co.uk` ([util.py:297-301](../../bridgy-main/util.py#L297-L301));
* `allow_redirects=False`, deliberately, because following a 3xx would convert the POST to a GET ([webutil/webmention.py:114-117](https://github.com/snarfed/webutil/blob/04dc1f9f80ca223e33964c9c710903d514d0a97e/webutil/webmention.py#L114-L117));
* timeout: 30 seconds, from `WEBMENTION_SEND_TIMEOUT` ([tasks.py:27](../../bridgy-main/tasks.py#L27));
* success: `resp.raise_for_status()`, so any non-2xx becomes `requests.HTTPError`; the spec's rule that any 2xx counts as success is therefore satisfied ([webutil/webmention.py:122-124](https://github.com/snarfed/webutil/blob/04dc1f9f80ca223e33964c9c710903d514d0a97e/webutil/webmention.py#L122-L124), [spec §3.1.3](https://www.w3.org/TR/webmention/#sender-notifies-receiver)).

Bridgy's own [`webmention.py`](../../bridgy-main/webmention.py) is the *inbound* side and does not send anything: it advertises `https://brid.gy/publish/webmention` via both a `<link rel="webmention">` tag and a `Link:` header for HEAD requests to `/publish/<silo>` ([webmention.py:22-35](../../bridgy-main/webmention.py#L22-L35)), and provides the mf2-fetching base view used by `/publish/webmention`, which accepts incoming Webmentions and turns them into publish requests into the silo, answering `201` with a `Location` header ([webmention.py:38-118](../../bridgy-main/webmention.py#L38-L118), [publish.py:703-738](../../bridgy-main/publish.py#L703-L738)).

### 14. Recording results and failures

The loop mutates the entity's per-target lists in place ([tasks.py:614-665](../../bridgy-main/tasks.py#L614-L665)):

| Outcome | Recorded in | Entity status after |
| --- | --- | --- |
| 2xx from the endpoint | `sent` + `source.last_webmention_sent` (and `source.webmention_endpoint` when the target is on one of the source's own domains) | `complete` |
| no endpoint discovered | `skipped` | `complete` |
| malformed URL (`ValueError` from `get_webmention_target`/`send`) | `skipped` | `complete` |
| 4xx other than 429, or DNS lookup failure | `failed` | `complete` |
| 5xx, timeout, connection failure, 429 | `error` (and the task returns HTTP 304) | `error` |

`sent`, `skipped` and `failed` are terminal for that run; `error` triggers `self.release('error')` ([tasks.py:667-671](../../bridgy-main/tasks.py#L667-L671)), which clears the lease and sets the status back to `error` ([tasks.py:737-749](../../bridgy-main/tasks.py#L737-L749)) so the next attempt retries them. Every run starts by re-adding `error` and `failed` targets to the working set ([tasks.py:597-600](../../bridgy-main/tasks.py#L597-L600)).

Success also updates the source in a transaction: `last_webmention_sent = now`, and `webmention_endpoint` is set to the endpoint discovered on one of the user's own domains ([tasks.py:756-773](../../bridgy-main/tasks.py#L756-L773)). `last_webmention_sent` feeds `poll_period()`, so a source that keeps producing Webmentions keeps its fast poll cadence.

### 15. Task orchestration, retries and delivery

Tasks are Google Cloud Tasks App Engine HTTP requests created through `google.cloud.tasks_v2` ([util.py:17](../../bridgy-main/util.py#L17), [:151-177](../../bridgy-main/util.py#L151-L177)) against the queue path `projects/{APP_ID}/locations/us-central1/queues/{queue}` ([util.py:107](../../bridgy-main/util.py#L107)). Each task POSTs a form-encoded body to `/_ah/queue/{queue}` on the `background` service; in local dev the call is logged instead of executed ([util.py:160-177](../../bridgy-main/util.py#L160-L177), and the README's sample log line at [README.md:49-59](../../bridgy-main/README.md#L49-L59)).

Queues are declared in [queue.yaml](../../bridgy-main/queue.yaml): `poll`, `poll-now`, `discover`, `propagate`, `propagate-blogpost`, `datastore-backup`, all targeting the `background` service. `propagate` runs at 1/s with `max_concurrent_requests: 2`, `task_retry_limit: 30`, `task_age_limit: 1d`, `min_backoff_seconds: 30` ([queue.yaml:28-35](../../bridgy-main/queue.yaml#L28-L35)). The `background` service is a separately deployed App Engine service running `background:app` under gunicorn with a 600 s timeout on a single B1 instance ([background.yaml](../../bridgy-main/background.yaml), [background.py](../../bridgy-main/background.py), [flask_background.py](../../bridgy-main/flask_background.py)).

Task handlers are registered on that app at `/_ah/queue/poll`, `/poll-now`, `/discover`, `/propagate`, `/propagate-blogpost` ([tasks.py:874-878](../../bridgy-main/tasks.py#L874-L878)). Retries are the queue's job: the handler returns `ERROR_HTTP_RETURN_CODE = 304` for retryable failures, chosen so that transient upstream errors do not look like server errors in dashboards ([util.py:80-86](../../bridgy-main/util.py#L80-L86)); the background app's exception handler also converts 5xx, rate-limit codes, transient codes and connection failures into 304 ([flask_background.py:28-44](../../bridgy-main/flask_background.py#L28-L44)).

Concurrency is guarded inside the handler; the queue contributes the 1/s rate and `max_concurrent_requests: 2` caps. [`lease()`](../../bridgy-main/tasks.py#L673-L708) transactionally loads the entity, returns success if it is already `complete`, fails (→ 304, retried) if another task holds a live lease, then sets status `processing` with `leased_until = now + LEASE_LENGTH` (12 minutes, slightly longer than the 10-minute request deadline; [tasks.py:563-564](../../bridgy-main/tasks.py#L563-L564)). [`complete()`](../../bridgy-main/tasks.py#L710-L735) and [`release()`](../../bridgy-main/tasks.py#L737-L749) are also transactional, and both tolerate a lost lease.

### 16. Persistence model and re-sends

[`models.Webmentions`](../../bridgy-main/models.py#L885-L969) is the base entity for both directions of this bookkeeping, with `Response` as the silo-response subclass ([models.py:972-1067](../../bridgy-main/models.py#L972-L1067)). Statuses are `new`, `processing`, `complete`, `error` ([models.py:890](../../bridgy-main/models.py#L890)); targets live in `sent`, `unsent`, `error`, `failed`, `skipped` ([models.py:898-903](../../bridgy-main/models.py#L898-L903)); `Response` adds `type`, `activities_json`, `response_json`, `old_response_jsons`, `urls_to_activity` and `original_posts` ([models.py:977-990](../../bridgy-main/models.py#L977-L990)).

State transitions:

```
new ──lease()──► processing ──complete()──► complete
                     │
                     └──release('error')──► error ──lease()──► processing
                                                  ▲
                     restart() sets status=new ────┘
```

`restart()` returns every target — including previously `sent`, `failed` and `skipped` ones — to `unsent`, clears the per-target lists, evicts cached endpoints, and enqueues a fresh propagate task ([models.py:947-969](../../bridgy-main/models.py#L947-L969)). `Response.restart` additionally re-adds any original posts whose syndication URLs appear in the response's activities ([models.py:1046-1067](../../bridgy-main/models.py#L1046-L1067)).

Re-sends happen when the silo response changes: `Response.get_or_save` compares `response_json` with `as1.activity_changed` and, on a change, appends the new version and calls `restart(source)` ([models.py:1004-1044](../../bridgy-main/models.py#L1004-L1044)). Users can force it with `POST /retry`, which re-runs OPD without refetching the h-feed and then restarts ([pages.py:413-434](../../bridgy-main/pages.py#L413-L434)). This matches Webmention §3.1.4's "if the source URL was updated, the sender SHOULD re-send".

Bridgy does **not** poll receivers for the status of sent Webmentions. `send` returns the `requests.Response`; the task logs it and records success ([tasks.py:641-643](../../bridgy-main/tasks.py#L641-L643)), and the `Location` header of a `201 Created` is only logged at debug level in webutil and then discarded ([webutil/webmention.py:122](https://github.com/snarfed/webutil/blob/04dc1f9f80ca223e33964c9c710903d514d0a97e/webutil/webmention.py#L122)). The stored record of a Webmention is "the target URL is in `sent`", with no status URL, no response code and no timestamp per target.

## Data flow

```
 Mastodon instance                 Bridgy background service                     Target site
 ─────────────────                 ─────────────────────────                     ───────────
  GET /api/v1/accounts/:id/statuses?limit=30
  GET /api/v1/statuses/:id/context
  GET /api/v1/statuses/:id/favourited_by | reblogged_by
  GET /api/v1/notifications ─────► Poll            /_ah/queue/poll
  (granary, group_id=SELF)          │  is_public(activity, object, author, actor)   [unlisted/private/direct dropped]
                                    │  backfeed()
                                    │    ├─ as1.original_post_discovery()   links in HTML content, tags,
                                    │    │                                   attachments, card, permashortcitations;
                                    │    │                                   HEAD-redirect resolution
                                    │    └─ _posse_post_discovery()         user's h-feed + permalinks:
                                    │                                        u-syndication / rel=syndication
                                    │                                          → SyndicatedPost(syndication, original)
                                    │    targets_for_response()             post → mentions
                                    │                                       comment → originals + mentions
                                    │                                       like/react/repost/rsvp → originals
                                    │
                                    └─ Response(unsent=[target…]) ──► Cloud Tasks queue "propagate"
                                                                             │  body: response_key=<key>
                                                                             ▼
                                              PropagateResponse  /_ah/queue/propagate
                                                ├─ lease()            new → processing, leased_until +12m
                                                ├─ source_url()       https://brid.gy/{type}/mastodon/{addr}/{id}
                                                ├─ webmention.discover(target)
                                                │      GET target → Link: rel=webmention
                                                │                 → <link>/<a rel="webmention">
                                                │                 → <meta http-equiv=refresh>
                                                ├─ webmention.send(endpoint, source, target)
                                                │      POST application/x-www-form-urlencoded
                                                │      source=…&target=…      ───────────────► POST /endpoint
                                                │      timeout 30s, allow_redirects=False        2xx
                                                └─ record: sent | skipped | failed | error
                                                   complete()  or  release('error') → HTTP 304 → queue retry
```

## Key functions

| Function | Location | Role |
| --- | --- | --- |
| `Mastodon` | [mastodon.py:54](../../bridgy-main/mastodon.py#L54) | Source model; key id `@user@instance`; instance-scoped URL canonicalizer |
| `Mastodon.new` | [mastodon.py:82](../../bridgy-main/mastodon.py#L82) | Builds the source entity from the OAuth auth entity's `user_json` |
| `Mastodon.URL_CANONICALIZER` | [mastodon.py:76](../../bridgy-main/mastodon.py#L76) | Canonicalizes post URLs, rejecting other domains |
| `Source.create_new` | [models.py:569](../../bridgy-main/models.py#L569) | Creates the source; enqueues the first `poll-now` and `poll` tasks |
| `Source.poll_period` | [models.py:345](../../bridgy-main/models.py#L345) | Polling frequency from account age, rate limiting and `last_webmention_sent` |
| `Source.get_activities_response` | [models.py:414](../../bridgy-main/models.py#L414) | Forces `group_id=SELF`, normalizes silo ids to tag URIs |
| `cron.replace_poll_tasks` | [cron.py:39](../../bridgy-main/cron.py#L39) | Re-adds poll tasks for sources idle for 2 days |
| `Poll.dispatch_request` | [tasks.py:71](../../bridgy-main/tasks.py#L71) | Poll task entry point; guards, duplicate detection, status bookkeeping |
| `Poll.poll` | [tasks.py:128](../../bridgy-main/tasks.py#L128) | Fetch, backfeed, conditional h-feed refetch |
| `Poll.backfeed` | [tasks.py:230](../../bridgy-main/tasks.py#L230) | Filter, extract responses, run discovery, save `Response` entities |
| `Discover.dispatch_request` | [tasks.py:509](../../bridgy-main/tasks.py#L509) | Single-post backfeed; recurses to the parent of a reply |
| `original_post_discovery.discover` | [original_post_discovery.py:52](../../bridgy-main/original_post_discovery.py#L52) | Candidate links to `originals`/`mentions`; adds POSSE results |
| `original_post_discovery.targets_for_response` | [original_post_discovery.py:197](../../bridgy-main/original_post_discovery.py#L197) | Chooses targets by response type |
| `original_post_discovery._posse_post_discovery` | [original_post_discovery.py:219](../../bridgy-main/original_post_discovery.py#L219) | `SyndicatedPost` lookup, then author h-feed fetch |
| `original_post_discovery._process_author` | [original_post_discovery.py:279](../../bridgy-main/original_post_discovery.py#L279) | Parses author page and h-feeds into h-entries |
| `original_post_discovery.process_entry` | [original_post_discovery.py:456](../../bridgy-main/original_post_discovery.py#L456) | Extracts `u-syndication`/`rel=syndication`, stores `SyndicatedPost` |
| `as1.original_post_discovery` (granary) | [granary/as1.py:548](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/as1.py#L548) | Extracts links from content HTML, resolves redirects, splits originals vs mentions |
| `Webmentions.get_or_save` | [models.py:919](../../bridgy-main/models.py#L919) | Merges target sets and enqueues a propagate task |
| `Response.add_task` / `util.add_propagate_task` | [models.py:996](../../bridgy-main/models.py#L996) / [util.py:135](../../bridgy-main/util.py#L135) | Enqueues the `propagate` task |
| `SendWebmentions.do_send_webmentions` | [tasks.py:596](../../bridgy-main/tasks.py#L596) | The send loop: recheck, discover, POST, record |
| `SendWebmentions.lease` / `complete` / `release` | [tasks.py:673](../../bridgy-main/tasks.py#L673) / [:710](../../bridgy-main/tasks.py#L710) / [:737](../../bridgy-main/tasks.py#L737) | Transactional entity state machine |
| `SendWebmentions.record_source_webmention` | [tasks.py:756](../../bridgy-main/tasks.py#L756) | Sets `last_webmention_sent` and `webmention_endpoint` |
| `PropagateResponse.source_url` | [tasks.py:809](../../bridgy-main/tasks.py#L809) | Builds the `https://brid.gy/{type}/mastodon/...` source URL |
| `util.add_task` | [util.py:151](../../bridgy-main/util.py#L151) | Creates the Cloud Tasks App Engine HTTP task |
| `util.get_webmention_target` | [util.py:304](../../bridgy-main/util.py#L304) | Resolves redirects; decides whether a URL can receive a Webmention |
| `util.webmention_endpoint_cache_key` | [util.py:218](../../bridgy-main/util.py#L218) | Cache key (scheme + domain, plus `/` for home pages) for discovered endpoints |
| `webmention.discover` (webutil) | [webutil/webmention.py:25](https://github.com/snarfed/webutil/blob/04dc1f9f80ca223e33964c9c710903d514d0a97e/webutil/webmention.py#L25) | Endpoint discovery: `Link:` header, then mf2 HTML tags, then meta refresh |
| `webmention.send` (webutil) | [webutil/webmention.py:90](https://github.com/snarfed/webutil/blob/04dc1f9f80ca223e33964c9c710903d514d0a97e/webutil/webmention.py#L90) | The HTTP POST itself |
| `handlers.Post.get_item` | [handlers.py:222](../../bridgy-main/handlers.py#L222) | Renders the mf2 source page the receiver fetches to verify a Webmention |
| `webmention_get_or_head` | [webmention.py:25](../../bridgy-main/webmention.py#L25) | Advertises Bridgy's own `/publish/webmention` endpoint (inbound direction) |

## Contrast with Bluesky

Bluesky is the other silo Bridgy listens to and publishes from, and it differs in ways that make the Mastodon path easier to read ([bluesky.py](../../bridgy-main/bluesky.py)):

* key id is the DID rather than a username, and `username` is the handle ([bluesky.py:21-52](../../bridgy-main/bluesky.py#L21-L52));
* the URL canonicalizer sets `redirects=False` because Bluesky does not answer HEAD requests, and detours `at://` URIs through `at_uri_to_web_url` plus a `staging.bsky.app` to `bsky.app` rewrite ([bluesky.py:29-32](../../bridgy-main/bluesky.py#L29-L32), [:104-116](../../bridgy-main/bluesky.py#L104-L116));
* `format_for_source_url` double-encodes AT URIs because they contain slashes, so the source URL shape differs ([bluesky.py:64-71](../../bridgy-main/bluesky.py#L64-L71));
* `get_activities_response` converts token and profile errors into `models.DisableSource`, whereas Mastodon relies on the generic `DISABLE_HTTP_CODES = ('401', '403', '404')` path in the poll ([bluesky.py:118-141](../../bridgy-main/bluesky.py#L118-L141), [mastodon.py:73](../../bridgy-main/mastodon.py#L73), [tasks.py:100-115](../../bridgy-main/tasks.py#L100-L115));
* Mastodon additionally needs instance-level block lists with a graceful fallback when the OAuth token predates the `follow` scope ([mastodon.py:138-150](../../bridgy-main/mastodon.py#L138-L150)).

## Drift from upstream

No drift in the vendored snapshot. On 2026-10-07 I fetched `snarfed/bridgy` `main` (HEAD `5549b276762e43b1bbad318e4d70eec90947b11f`, committed 2026-09-30T02:41:52Z) through the GitHub tree API and compared every blob with `git hash-object` against [bridgy-main/](../../bridgy-main): all 225 blobs match byte for byte, and the local file mtimes match that commit time. The snapshot is upstream as of that commit, so every `bridgy-main/...` line number above is also valid against that upstream revision.

Two dependencies are not vendored and are not pinned to commits:

* granary — `git+https://github.com/snarfed/granary.git` ([requirements.txt:12](../../bridgy-main/requirements.txt#L12)), and an editable local checkout at `../granary` ([pyproject.toml](../../bridgy-main/pyproject.toml)). References above are to `main` at `179317a041676d070ade6e4ff696ac70cefe19e5` (2026-10-07), the day I read it.
* webutil — `git+https://github.com/snarfed/webutil.git#egg=pywebutil` ([requirements.txt:17](../../bridgy-main/requirements.txt#L17)). References are to `main` at `04dc1f9f80ca223e33964c9c710903d514d0a97e` (2026-09-26).

Anything in those two libraries — the actual `POST`, endpoint discovery, `as1.original_post_discovery`, and the h-feed/mf2 parsing — can change without any change to the vendored Bridgy tree, so those claims are version-conditional on the commits above.

## Uncertainties / could not verify

* **Not executed.** I read the code but ran nothing; granary and webutil are not installed in this checkout, so their behaviour is described from source, not from observed requests. No live Mastodon instance or Webmention endpoint was contacted.
* **Cloud Tasks retry-on-non-2xx.** The queue-level retry parameters (`task_retry_limit`, `task_age_limit`, `min_backoff_seconds`) are directly readable in [queue.yaml:28-35](../../bridgy-main/queue.yaml#L28-L35) and documented in the [queue.yaml reference](https://docs.cloud.google.com/appengine/docs/standard/reference/queueref). That a non-2xx handler response (specifically Bridgy's 304) causes a retry is asserted by Cloud Tasks documentation and by the code's own comments ([util.py:80-86](../../bridgy-main/util.py#L80-L86)); the docs pages I fetched in this session returned navigation-only content, so I could not quote the retry rule verbatim. Treat the precise retry trigger as documented-but-unquoted.
* **`min_id` / `etag` are ignored for Mastodon.** This follows from granary `main`'s Mastodon signature taking `**kwargs` and containing no `min_id`/`etag`. It is upstream `main`, not a pinned revision, and a future granary change could implement a real cursor.
* **Gaps beyond one page of statuses.** Bridgy asks for `count=30` ([tasks.py:152](../../bridgy-main/tasks.py#L152)) and the poll loop never paginates, while the account statuses endpoint caps at 40 per page ([accounts docs](https://docs.joinmastodon.org/methods/accounts/#statuses)). An account posting more than 30 statuses between two polls would be missed. This is an inference from the docs plus the absence of pagination code, not something I observed or found documented.
* **Deleted statuses.** The Status docs state `text` is returned instead of `content` for deleted statuses. I found no Bridgy or granary code that handles that case explicitly; the inferred effect is an empty `content` and therefore no content-derived candidates.
* **Source-page verification.** That a receiver's GET of the Bridgy source page finds an anchor to the target is inferred from granary's `upstreamDuplicates` to mf2 `url` mapping and the `u-url` anchor template. I did not render a page to confirm the emitted HTML.
* **Which responses reach `targets_for_response` for boosts.** For a boost, granary sets the activity's `object` to the boosted status while `actor` stays the boosting account ([granary/mastodon.py:547-553](https://github.com/snarfed/granary/blob/179317a041676d070ade6e4ff696ac70cefe19e5/granary/mastodon.py#L547-L553)). Because `original_post_discovery.discover` reads the author from `activity.actor` first ([original_post_discovery.py:102](../../bridgy-main/original_post_discovery.py#L102)), links inside the *boosted* toot's content are scored as the boosting user's originals. I traced the code but did not confirm the intended product behaviour against tests specific to Mastodon boosts.

## Key sources

* Vendored snapshot: [bridgy-main/](../../bridgy-main) — [mastodon.py](../../bridgy-main/mastodon.py), [webmention.py](../../bridgy-main/webmention.py), [original_post_discovery.py](../../bridgy-main/original_post_discovery.py), [tasks.py](../../bridgy-main/tasks.py), [models.py](../../bridgy-main/models.py), [handlers.py](../../bridgy-main/handlers.py), [util.py](../../bridgy-main/util.py), [cron.py](../../bridgy-main/cron.py), [background.py](../../bridgy-main/background.py), [flask_background.py](../../bridgy-main/flask_background.py), [bluesky.py](../../bridgy-main/bluesky.py), [queue.yaml](../../bridgy-main/queue.yaml), [cron.yaml](../../bridgy-main/cron.yaml), [app.yaml](../../bridgy-main/app.yaml), [background.yaml](../../bridgy-main/background.yaml), [requirements.txt](../../bridgy-main/requirements.txt), [pyproject.toml](../../bridgy-main/pyproject.toml)
* Upstream Bridgy: https://github.com/snarfed/bridgy (HEAD `5549b276762e43b1bbad318e4d70eec90947b11f`, 2026-09-30)
* Granary: https://github.com/snarfed/granary — [`granary/as1.py`](https://github.com/snarfed/granary/blob/main/granary/as1.py), [`granary/mastodon.py`](https://github.com/snarfed/granary/blob/main/granary/mastodon.py), [`granary/source.py`](https://github.com/snarfed/granary/blob/main/granary/source.py), [`granary/microformats2.py`](https://github.com/snarfed/granary/blob/main/granary/microformats2.py), [`granary/templates/macros.html`](https://github.com/snarfed/granary/blob/main/granary/templates/macros.html)
* Webutil: https://github.com/snarfed/webutil — [`webutil/webmention.py`](https://github.com/snarfed/webutil/blob/main/webutil/webmention.py), [`webutil/util.py`](https://github.com/snarfed/webutil/blob/main/webutil/util.py)
* Mastodon API: [Status entity](https://docs.joinmastodon.org/entities/Status/), [GET /api/v1/accounts/:id/statuses](https://docs.joinmastodon.org/methods/accounts/#statuses), [statuses methods](https://docs.joinmastodon.org/methods/statuses/), [notifications](https://docs.joinmastodon.org/methods/notifications/), [OAuth scopes](https://docs.joinmastodon.org/api/oauth-scopes/) (docs content last updated 2026-05-22 per the Status page)
* Webmention: [W3C Recommendation, 12 January 2017](https://www.w3.org/TR/webmention/) — sections [3.1.2 sender discovers receiver endpoint](https://www.w3.org/TR/webmention/#sender-discovers-receiver-webmention-endpoint), [3.1.3 sender notifies receiver](https://www.w3.org/TR/webmention/#sender-notifies-receiver), [3.1.4 updated posts](https://www.w3.org/TR/webmention/#sending-webmentions-for-updated-posts), [3.2.2 verification](https://www.w3.org/TR/webmention/#webmention-verification)
* App Engine / Cloud Tasks: [queue.yaml reference](https://docs.cloud.google.com/appengine/docs/standard/reference/queueref), [Cloud Tasks queue config](https://docs.cloud.google.com/tasks/docs/configuring-queues), [REST `projects.locations.queues`](https://docs.cloud.google.com/tasks/docs/reference/rest/v2/projects.locations.queues)

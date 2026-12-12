# pint

Pint is an alternative frontend for Pinterest. It fetches and parses the real site on the backend,
the frontend is its own thing. No account, no login wall, no app nag, and your browser never talks to
Pinterest directly.

The point is navigation. On Pinterest, opening a pin throws away the grid you were reading. Here it
opens on top of it instead, and stacks, so you can dig as deep as you want and still get back.

<img width="1656" height="1291" alt="Screenshot 2026-08-24 at 22 57 17" src="https://github.com/user-attachments/assets/fcb1dad2-d324-4806-8e9f-ee7d50f3e815" />

## Features

- pins open in stacked **layers** over the grid, never instead of it
- masonry grid that lazy loads without reshuffling what you've already seen
- a trail of every layer you opened, click any of them to jump back
- stash pins with `s` as you browse, at any depth
- save a stash as a named **shelf**, kept server side
- hold `s` or right-click to file a pin straight into a shelf
- compare view, the whole stash in one grid
- tap `space` to peek at anything without clicking
- keyword chips on every pin, straight from Pinterest's own tags
- back and forward drive the layer stack
- shareable urls, the whole dig included (`/?q=coats&pin=123,456,789`)
- works properly on a phone, gestures and all
- no dependencies, no build step, no framework


### Pin preview

![pint](https://github.com/user-attachments/assets/3570b7f8-8cd5-4ec6-8f5c-3a6da3dee2dd)

### Stacking pins
The core of the app is the ability to open details of pins on top of one another:

<img width="800" height="689" alt="ScreenRecording2026-08-24at23 07 49-ezgif com-optimize" src="https://github.com/user-attachments/assets/00b40928-fe35-44f3-9403-008d3f0b8907" />


## Keys

| Key         | Does                                                                 |
|-------------|----------------------------------------------------------------------|
| `←` `→`     | move sideways. the big image in a layer, the shelf in a zoom, the selection on the grid |
| `space`     | tap to peek, tap again to dismiss                                    |
| `s`         | tap to stash, hold to pick a shelf to file it into                   |
| right-click | the same shelf picker, on any pin                                    |
| `esc`       | step back one thing at a time                                        |
| `/`         | jump to the search box                                               |

On a phone: tap to open, long-press for the shelf picker, swipe the big image to move through the feed.

![pint](https://github.com/user-attachments/assets/02fd6565-0e59-4607-9617-a6ee95032cab)

## Running

```bash
npm start          # http://localhost:3000
```

Node 20+. Nothing to install.

### Docker

```bash
docker compose up -d
```

Saved shelves are the only thing that lives on disk — one JSON file in `PINT_DATA` (the `pint-data`
volume by default), so that's the only thing worth backing up. The stash and your recent searches sit
in the browser and don't follow you between devices. If results ever come back empty, run with
`PINT_DEBUG=1` and the logs will show you exactly what Pinterest replied.

## For agents / API

Pint has no auth of its own. Put something in front of it that does, such as an authentik outpost
on the reverse proxy; everything below is open to whoever can reach the port, so don't expose it
without that.

Everything the UI does goes through a small JSON API, so a script or an AI agent can use it directly.
A running instance describes it at `/llms.txt` (linked from the page's `<head>`), and `GET /api` lists
the endpoints as JSON:

```bash
# search; pass the returned bookmark back for the next page
curl 'http://localhost:3000/api/search?q=long+black+coat'
curl 'http://localhost:3000/api/search?q=long+black+coat&bookmark=<bookmark>'

# shelves: list (add ?full=1 for every pin, ?index=1 for which shelf holds which pin)
curl http://localhost:3000/api/shelves

# create a shelf; pins can be pin objects from a search or bare pin ids
curl -X POST http://localhost:3000/api/shelves -H 'Content-Type: application/json' \
  -d '{"name": "dress under coat", "pins": ["1125968650000000", "823806956891234567"]}'

# add pins, rename (either or both)
curl -X PATCH http://localhost:3000/api/shelves/<shelfId> -H 'Content-Type: application/json' \
  -d '{"addPins": ["1125968650000000"], "name": "dress under coat"}'

# take one pin out, or delete the shelf
curl -X DELETE http://localhost:3000/api/shelves/<shelfId>/pins/<pinId>
curl -X DELETE http://localhost:3000/api/shelves/<shelfId>
```

Bare ids are looked up on Pinterest when they're saved. Any it can't resolve come back in a
`skipped` list rather than failing the request. Opaque ids (`e1_Afq…`) only resolve if this server
has seen them in a feed since it started, so search first and then save.

When driving the UI in a browser instead:

- every pin, wherever it shows (grid, related feed, stash, shelf), is an element with `data-id` set to
  its pin id. Target that, not a position: the masonry appends to columns as it loads, so DOM order
  shifts under you.
- per-pin buttons carry the pin's title in their accessible name (`Add to shelf: <title>`,
  `Remove from shelf: <title>`), and the grid's `+` reports stash state with `aria-pressed`.
- the search grid and each layer's related feed have `data-state` (`idle`, `loading`, `ready`,
  `done`, `error`) and `aria-busy`, so wait on those rather than on timers. `#grid` also carries
  `data-count`.
- naming a new shelf or renaming one happens in an inline field, never `prompt()`. Deleting a shelf
  and clearing the stash still ask through `confirm()`, which automated browsers usually decline;
  use the API for those.

## The Pinterest side

It calls Pinterest's own internal `/resource/<Name>/get/` endpoints — the same ones the site uses.
Two undocumented things are needed to avoid a 403, both handled in `pinterest.js`:

- `X-CSRFToken` has to match the `csrftoken` cookie. Nothing validates the value, so we mint one and
  send it in both places.
- `X-Pinterest-PWS-Handler` has to name the page the call would have come from. Get it wrong and you
  get `403 Invalid Resource Request` even with a perfectly good CSRF pair.

None of this is official and it can break whenever Pinterest feels like it. Worth knowing: from a
datacenter or VPN IP you'll often get a cheerful `200` with zero results, which looks like a bug here
but isn't.

## Notes

The masonry is hand-rolled. CSS `column-count` re-flows every item when you append, so lazy loading
shuffles everything above you mid-scroll. Each column is its own element and new cards go to the
shortest one, so nothing on screen moves.

### Mobile

<img width="550" height="1066" alt="Screenshot 2026-08-24 at 23 02 35" src="https://github.com/user-attachments/assets/5f61d301-539b-4f8e-baaa-46d225ca0996" />

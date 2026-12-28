# Design principles: DeckMix

Tokens live in `../src/index.css`; use them, not new values.

- Dark, layered surfaces (`surface-0` to `surface-3`), Inter font.
- Deck A blue, deck B orange, accent purple, `live` green, `warn` yellow, `danger` red. A color keeps one meaning.
- State is never shown by color or motion alone.
- Target height about 710 CSS px; things look about 24% smaller than their CSS size on the owner's screen.
